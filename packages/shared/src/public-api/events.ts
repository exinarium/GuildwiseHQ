import { z } from 'zod';
import type { ApiScope } from './scopes.ts';

/** The outbound event catalogue of the public API (`/api/v1/events`, the stream and webhooks). */
export const PUBLIC_EVENT_API_VERSION = 'v1' as const;

/** Event family -> the read scope a key needs to receive it. */
export const PUBLIC_EVENT_FAMILIES = {
  card: 'board:read',
  desk: 'desk:read',
  ci: 'ci:read',
  deploy: 'deploy:read',
  ada: 'ada:read',
} as const satisfies Record<string, ApiScope>;
export type PublicEventFamily = keyof typeof PUBLIC_EVENT_FAMILIES;

export const PUBLIC_EVENT_TYPES = [
  'card.created',
  'card.updated',
  'card.moved',
  'card.done',
  'card.cancelled',
  'desk.item_opened',
  'desk.item_closed',
  'ci.run_started',
  'ci.run_finished',
  'deploy.requested',
  'deploy.started',
  'deploy.finished',
  'ada.decision',
  'ada.report_posted',
  'ping',
] as const;
export type PublicEventType = (typeof PUBLIC_EVENT_TYPES)[number];
/** What a subscription may list: `ping` is only sent on request. */
export const SUBSCRIBABLE_EVENT_TYPES = PUBLIC_EVENT_TYPES.filter((t) => t !== 'ping');

export const familyOf = (t: PublicEventType): PublicEventFamily | 'ping' =>
  t === 'ping' ? 'ping' : (t.split('.')[0] as PublicEventFamily);

export const PublicActorSchema = z.object({
  kind: z.enum(['owner', 'person', 'agent', 'ada', 'key', 'system']),
  name: z.string(),
});
export type PublicActor = z.infer<typeof PublicActorSchema>;

export const PublicSubjectSchema = z.object({
  kind: z.enum(['card', 'desk_item', 'ci_run', 'deploy_run', 'ada_action', 'webhook']),
  id: z.string(),
  ref: z.string().optional(),
});

export const PublicEventSchema = z.object({
  id: z.string(),
  seq: z.number().int().nonnegative(),
  type: z.enum(PUBLIC_EVENT_TYPES),
  apiVersion: z.literal(PUBLIC_EVENT_API_VERSION),
  occurredAt: z.iso.datetime(),
  orgId: z.string(),
  projectId: z.string().nullable(),
  subject: PublicSubjectSchema,
  actor: PublicActorSchema,
  data: z.record(z.string(), z.unknown()),
});
export type PublicEvent = z.infer<typeof PublicEventSchema>;

const S = z.string().nullable();

/** One strict shape per type: only these keys ever leave the server. */
export const PUBLIC_EVENT_DATA = {
  'card.created': z.object({ title: z.string(), stage: S, status: S, repoId: S }).strict(),
  'card.updated': z.object({ fields: z.array(z.string()) }).strict(),
  'card.moved': z.object({ fromStage: S, toStage: S, status: S }).strict(),
  'card.done': z.object({ landed: S, toStage: S }).strict(),
  'card.cancelled': z.object({ reason: z.string().max(200), cause: S }).strict(),
  'desk.item_opened': z
    .object({
      itemId: z.string(),
      kind: S,
      subkind: S,
      level: S,
      title: z.string(),
      keyMayAct: z.boolean(),
    })
    .strict(),
  'desk.item_closed': z.object({ itemId: z.string(), resolution: S, by: S }).strict(),
  'ci.run_started': z
    .object({ runId: z.string(), repoId: S, commit: S, status: z.literal('running') })
    .strict(),
  'ci.run_finished': z
    .object({
      runId: z.string(),
      repoId: S,
      commit: S,
      status: z.enum(['passed', 'failed', 'error']),
    })
    .strict(),
  'deploy.requested': z.object({ runId: z.string(), env: S, production: z.boolean().nullable() }).strict(),
  'deploy.started': z.object({ runId: z.string(), env: S }).strict(),
  'deploy.finished': z
    .object({ runId: z.string(), env: S, status: z.enum(['succeeded', 'failed', 'refused']), commit: S })
    .strict(),
  'ada.decision': z
    .object({
      actionId: z.string(),
      class: z.string(),
      verdict: z.enum(['acted', 'decided', 'undone']),
      summary: z.string().max(200),
    })
    .strict(),
  'ada.report_posted': z.object({ itemId: z.string() }).strict(),
  ping: z.object({}).strict(),
} as const satisfies Record<PublicEventType, z.ZodType>;

const EX_AT = '2026-01-15T10:00:00.000Z';
const ex = (
  seq: number,
  type: PublicEventType,
  subject: PublicEvent['subject'],
  data: Record<string, unknown>,
  actor: PublicActor = { kind: 'person', name: 'Sam' },
  projectId: string | null = 'b1f0c2a4-0000-4000-8000-000000000001',
): PublicEvent => ({
  id: type === 'ping' ? 'evt_ping_00000000-0000-4000-8000-000000000000' : `evt_${seq}`,
  seq,
  type,
  apiVersion: 'v1',
  occurredAt: EX_AT,
  orgId: 'a0000000-0000-4000-8000-000000000001',
  projectId,
  subject,
  actor,
  data,
});
const card = { kind: 'card', id: 'c1', ref: 'GWP-12' } as const;
const run = (kind: 'ci_run' | 'deploy_run') => ({ kind, id: 'r1' }) as const;

/** One documented example payload per type (also the source of the table in docs/api/events.md). */
export const PUBLIC_EVENT_EXAMPLES: Record<PublicEventType, PublicEvent> = {
  'card.created': ex(101, 'card.created', card, {
    title: 'Add search',
    stage: 'spec',
    status: 'queued',
    repoId: null,
  }),
  'card.updated': ex(102, 'card.updated', card, { fields: ['title', 'description'] }),
  'card.moved': ex(103, 'card.moved', card, { fromStage: 'build', toStage: 'review', status: 'queued' }),
  'card.done': ex(104, 'card.done', card, { landed: 'https://example.com/pr/7', toStage: 'done' }),
  'card.cancelled': ex(105, 'card.cancelled', card, { reason: 'Not needed any more', cause: null }),
  'desk.item_opened': ex(
    106,
    'desk.item_opened',
    { kind: 'desk_item', id: 'd1' },
    {
      itemId: 'd1',
      kind: 'escalation',
      subkind: null,
      level: 'decision',
      title: 'Which database?',
      keyMayAct: false,
    },
  ),
  'desk.item_closed': ex(
    107,
    'desk.item_closed',
    { kind: 'desk_item', id: 'd1' },
    {
      itemId: 'd1',
      resolution: 'answered',
      by: 'Sam',
    },
  ),
  'ci.run_started': ex(
    108,
    'ci.run_started',
    run('ci_run'),
    {
      runId: 'r1',
      repoId: null,
      commit: 'abc123',
      status: 'running',
    },
    { kind: 'system', name: 'system' },
  ),
  'ci.run_finished': ex(
    109,
    'ci.run_finished',
    run('ci_run'),
    {
      runId: 'r1',
      repoId: null,
      commit: 'abc123',
      status: 'passed',
    },
    { kind: 'system', name: 'system' },
  ),
  'deploy.requested': ex(110, 'deploy.requested', run('deploy_run'), {
    runId: 'r1',
    env: 'staging',
    production: false,
  }),
  'deploy.started': ex(
    111,
    'deploy.started',
    run('deploy_run'),
    { runId: 'r1', env: 'staging' },
    {
      kind: 'system',
      name: 'system',
    },
  ),
  'deploy.finished': ex(
    112,
    'deploy.finished',
    run('deploy_run'),
    {
      runId: 'r1',
      env: 'staging',
      status: 'succeeded',
      commit: 'abc123',
    },
    { kind: 'system', name: 'system' },
  ),
  'ada.decision': ex(
    113,
    'ada.decision',
    { kind: 'ada_action', id: 'x1' },
    {
      actionId: 'x1',
      class: 'card.release',
      verdict: 'acted',
      summary: 'GWP-12',
    },
    { kind: 'ada', name: 'Ada' },
    null,
  ),
  'ada.report_posted': ex(
    114,
    'ada.report_posted',
    { kind: 'desk_item', id: 'd2' },
    { itemId: 'd2' },
    {
      kind: 'ada',
      name: 'Ada',
    },
    null,
  ),
  ping: ex(0, 'ping', { kind: 'webhook', id: 'w1' }, {}, { kind: 'system', name: 'system' }, null),
};

/** `card.*` or a full type. Unknown patterns are refused at subscription time. */
export function isEventPattern(p: string): boolean {
  if (p.endsWith('.*')) return p.slice(0, -2) in PUBLIC_EVENT_FAMILIES;
  return (SUBSCRIBABLE_EVENT_TYPES as readonly string[]).includes(p);
}
export function matchesTypes(patterns: readonly string[], type: PublicEventType): boolean {
  return patterns.some((p) => (p.endsWith('.*') ? type.startsWith(p.slice(0, -1)) : p === type));
}

// ---------------------------------------------------------------------------------------------- mapper

export interface MapLookup {
  card(id: string): { ref: string; title: string; stage: string | null; status: string | null } | undefined;
  run(id: string): { repoId: string | null; commit: string | null } | undefined;
  desk(id: string): { level: string | null; keyMayAct: boolean } | undefined;
}
export interface MapInput {
  seq: number;
  type: string;
  payload: Record<string, any>;
  orgId: string;
  projectId: string | null;
  createdAt: Date;
  actor: PublicActor;
  lookup: MapLookup;
}

/** Internal event types that may map to a public event (the SQL prefilter). */
export const MAPPED_INTERNAL_TYPES: readonly string[] = [
  'CardCreated',
  'CardUpdated',
  'CardSpecified',
  'CardMovedByManager',
  'StageCompleted',
  'CardFinalized',
  'CardCancelled',
  'DeskItemCreated',
  'QuestionRaised',
  'DeskItemResolved',
  'QuestionAnswered',
  'CiRunStarted',
  'CiRunFinished',
  'DeployRunRequested',
  'DeployRunStarted',
  'DeployRunFinished',
  'CeoActionTaken',
  'CeoDecisionRecorded',
  'CeoActionUndone',
];
/** Org-level events (no project): only the Ada family, and only for keys with `ada:read`. */
export const ORG_LEVEL_INTERNAL_TYPES: readonly string[] = [
  'CeoActionTaken',
  'CeoDecisionRecorded',
  'CeoActionUndone',
  'DeskItemCreated',
];

const str = (v: unknown, max = 300): string | null => (typeof v === 'string' ? v.slice(0, max) : null);

/** One public event, or null for an event the catalogue does not publish. Data is thin and strict. */
export function toPublicEvent(e: MapInput): PublicEvent | null {
  const p = e.payload ?? {};
  const base = {
    seq: e.seq,
    id: `evt_${e.seq}`,
    apiVersion: 'v1' as const,
    occurredAt: e.createdAt.toISOString(),
  };
  const mk = (
    type: PublicEventType,
    subject: PublicEvent['subject'],
    data: Record<string, unknown>,
  ): PublicEvent | null => {
    const parsed = PUBLIC_EVENT_DATA[type].safeParse(data);
    if (!parsed.success) return null;
    return {
      ...base,
      type,
      orgId: e.orgId,
      projectId: e.projectId,
      subject,
      actor: e.actor,
      data: parsed.data as Record<string, unknown>,
    };
  };
  const cardSubject = (id: unknown): PublicEvent['subject'] | null => {
    if (typeof id !== 'string') return null;
    const c = e.lookup.card(id);
    return { kind: 'card', id, ...(c ? { ref: c.ref } : {}) };
  };
  switch (e.type) {
    case 'CardCreated': {
      const s = cardSubject(p.cardId);
      return (
        s &&
        mk('card.created', s, {
          title: str(p.title) ?? '',
          stage: str(p.stage),
          status: str(p.status),
          repoId: str(p.repoId),
        })
      );
    }
    case 'CardUpdated':
    case 'CardSpecified': {
      const s = cardSubject(p.cardId);
      const fields =
        p.changes && typeof p.changes === 'object' ? Object.keys(p.changes as object).slice(0, 30) : [];
      return s && mk('card.updated', s, { fields });
    }
    case 'CardMovedByManager': {
      const s = cardSubject(p.cardId);
      return (
        s &&
        mk('card.moved', s, { fromStage: str(p.fromStage), toStage: str(p.toStage), status: str(p.status) })
      );
    }
    case 'StageCompleted': {
      const s = cardSubject(p.cardId);
      const c = typeof p.cardId === 'string' ? e.lookup.card(p.cardId) : undefined;
      return (
        s &&
        mk('card.moved', s, {
          fromStage: str(p.fromStage),
          toStage: str(p.toStage),
          status: c?.status ?? null,
        })
      );
    }
    case 'CardFinalized': {
      const s = cardSubject(p.cardId);
      const r = (p.resultRef ?? {}) as Record<string, unknown>;
      return (
        s &&
        mk('card.done', s, {
          landed: str(r.prUrl, 500) ?? str(r.mergeCommit, 100) ?? str(r.pushedBranch, 200),
          toStage: str(p.toStage),
        })
      );
    }
    case 'CardCancelled': {
      const s = cardSubject(p.cardId);
      return s && mk('card.cancelled', s, { reason: str(p.reason, 200) ?? '', cause: str(p.cause) });
    }
    case 'DeskItemCreated':
    case 'QuestionRaised': {
      const id = str(p.deskItemId, 100);
      if (!id) return null;
      if (e.type === 'DeskItemCreated' && p.subkind === 'ceo_report')
        return mk('ada.report_posted', { kind: 'desk_item', id }, { itemId: id });
      const d = e.lookup.desk(id);
      return mk(
        'desk.item_opened',
        { kind: 'desk_item', id, ...(p.cardId ? cardRef(e, p.cardId) : {}) },
        {
          itemId: id,
          kind: e.type === 'QuestionRaised' ? 'question' : str(p.kind),
          subkind: str(p.subkind),
          level: d?.level ?? null,
          title: str(p.title ?? p.question, 300) ?? '',
          keyMayAct: d?.keyMayAct ?? false,
        },
      );
    }
    case 'DeskItemResolved':
    case 'QuestionAnswered': {
      const id = str(p.deskItemId, 100);
      if (!id) return null;
      const by = (p.by ?? p.answeredBy) as { name?: unknown; userName?: unknown } | undefined;
      return mk(
        'desk.item_closed',
        { kind: 'desk_item', id },
        {
          itemId: id,
          resolution: e.type === 'QuestionAnswered' ? 'answered' : str(p.resolution),
          by: str(by?.name ?? by?.userName, 100) ?? e.actor.name,
        },
      );
    }
    case 'CiRunStarted':
    case 'CiRunFinished': {
      const id = str(p.runId, 100);
      if (!id) return null;
      const r = e.lookup.run(id);
      const finished = e.type === 'CiRunFinished';
      return mk(
        finished ? 'ci.run_finished' : 'ci.run_started',
        { kind: 'ci_run', id },
        {
          runId: id,
          repoId: r?.repoId ?? null,
          commit: r?.commit ?? null,
          status: finished ? p.outcome : 'running',
        },
      );
    }
    case 'DeployRunRequested':
    case 'DeployRunStarted':
    case 'DeployRunFinished': {
      const id = str(p.runId, 100);
      if (!id) return null;
      const subject = { kind: 'deploy_run', id } as const;
      if (e.type === 'DeployRunStarted') return mk('deploy.started', subject, { runId: id, env: str(p.env) });
      if (e.type === 'DeployRunRequested')
        return mk('deploy.requested', subject, {
          runId: id,
          env: str(p.env),
          production: typeof p.production === 'boolean' ? p.production : null,
        });
      return mk('deploy.finished', subject, {
        runId: id,
        env: str(p.env),
        status: p.outcome,
        commit: str(p.deployedCommit, 64),
      });
    }
    case 'CeoActionTaken':
    case 'CeoDecisionRecorded':
    case 'CeoActionUndone': {
      const id = str(p.actionId ?? p.decisionId, 100);
      if (!id) return null;
      return mk(
        'ada.decision',
        { kind: 'ada_action', id },
        {
          actionId: id,
          class: str(p.class, 100) ?? '',
          verdict:
            e.type === 'CeoActionTaken' ? 'acted' : e.type === 'CeoActionUndone' ? 'undone' : 'decided',
          summary: str(p.subjectLabel ?? p.decision, 200) ?? '',
        },
      );
    }
    default:
      return null;
  }
}

function cardRef(e: MapInput, id: unknown): { ref?: string } {
  const c = typeof id === 'string' ? e.lookup.card(id) : undefined;
  return c ? { ref: c.ref } : {};
}

/** The key that makes one real-world change one delivery, even when two internal events describe it. */
export function dedupeKeyOf(ev: PublicEvent): string | null {
  if (ev.type === 'desk.item_opened' || ev.type === 'desk.item_closed') return `${ev.type}:${ev.subject.id}`;
  return null;
}
