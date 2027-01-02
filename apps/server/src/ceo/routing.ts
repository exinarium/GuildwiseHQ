import { randomUUID } from 'node:crypto';
import {
  DESK_SUBKIND,
  type DomainEvent,
  INVOLVEMENT_HOLD_MINUTES,
  involvementOf,
  involvementRoute,
  REPORTER,
  ROUTING_EXEMPT_SUBKINDS,
  streamId,
  WORKING_BRANCH_SUBKIND,
} from '@aom/shared';
import { orgOwnerId } from '../auth/org-context.ts';
import { projectScope } from '../commands/common.ts';
import { actorOf, systemBy } from '../commands/phase-events.ts';
import type { Ctx } from '../context.ts';
import type { Tx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { ceoActive, ceoReachable } from './state.ts';

/** Items the owner owns although they name no addressee. */
const OWNERS_UNADDRESSED: readonly string[] = ['recipe_approval', 'deploy_release', 'definition'];

/**
 * Desk routing (docs/design/ceo-front-door.md step 3, replacing the BA reporter's routing of Part B): non-urgent items
 * are held, hidden from the desk, for the CEO's triage (it is woken by the item). The hold ends when the CEO decides or at
 * the deadline (`REPORTER.triageWindowMinutes`), whichever comes first: the CEO never blocks anything, and the sweep
 * (`ceo/signals.ts`) releases expired holds. Urgent items (approvals, escalations, pinned or blocking items, the loop
 * breaker's alert) reach the owner at once, unchanged.
 *
 * Only a CEO that is active (not paused) and reachable holds items: an offline CEO or a paused one holds nothing, so
 * the owner sees everything unchanged. There is no BA fallback any more and no per-organization switch.
 *
 * It runs inside the append transaction of every `DeskItemCreated` / `QuestionRaised` (the event store's interceptor
 * hook), so every emitter is covered and the decision is recorded in the event (`triage`), never recomputed on replay.
 */
export function createRoutingInterceptor(ctx: Ctx) {
  return async (tx: Tx, inputs: AppendInput[]): Promise<AppendInput[]> => {
    if (!inputs.some((i) => i.event.type === 'DeskItemCreated' || i.event.type === 'QuestionRaised'))
      return inputs;
    const now = ctx.clock.now();
    const cache = new Map<string, boolean>();
    const ceoHolds = async (orgId: string): Promise<boolean> => {
      if (!cache.has(orgId))
        cache.set(orgId, !!(await ceoActive(tx, orgId)) && (await ceoReachable(tx, orgId, now)).ok);
      return cache.get(orgId) === true;
    };
    const involvementDeadline = () =>
      new Date(now.getTime() + INVOLVEMENT_HOLD_MINUTES * 60_000).toISOString();
    const policyOf = new Map<string, Awaited<ReturnType<typeof ceoActive>>>();
    const ownerOf = new Map<string, string>();
    const routeOf = async (
      orgId: string,
      kind: string,
      subkind: string | undefined,
      data: Record<string, unknown> | undefined,
      addresseeUserId: string | undefined,
    ) => {
      if (!(await ceoHolds(orgId))) return null;
      if (!policyOf.has(orgId)) policyOf.set(orgId, await ceoActive(tx, orgId));
      const ceo = policyOf.get(orgId);
      if (!ceo) return null;
      if (!ownerOf.has(orgId)) ownerOf.set(orgId, await orgOwnerId(tx, orgId));
      const route = involvementRoute(ceo.policy, kind, subkind, {
        approvalStage: data?.design ? 'design_gate' : undefined,
        highRisk: data?.highRisk === true,
        devopsSwitchItem: !!(data?.devopsSwitch || data?.blockedBy),
        destructive: data?.destructive === true,
        // A starter's or a member's step, or another person's computer, is theirs: the level does not hand it to Ada.
        // A recipe, release or new-role notice names no addressee: it is the owner's (and the floor reads `data.ownerOnly`).
        addresseeIsOwner: addresseeUserId
          ? addresseeUserId === ownerOf.get(orgId)
          : OWNERS_UNADDRESSED.includes(subkind ?? ''),
        data,
      });
      return { route, level: involvementOf(ceo.policy).level };
    };
    const deadline = () => new Date(now.getTime() + REPORTER.triageWindowMinutes * 60_000).toISOString();

    const out: AppendInput[] = [];
    for (const input of inputs) {
      const ev = input.event as DomainEvent;
      const orgId = input.scope.orgId;
      if (!orgId) {
        out.push(input);
        continue;
      }
      if (ev.type === 'DeskItemCreated') {
        const p = ev.payload;
        const subkind = p.subkind ?? '';
        if (p.kind === 'rating' || ROUTING_EXEMPT_SUBKINDS.includes(subkind) || !(await ceoHolds(orgId))) {
          out.push(input);
          continue;
        }
        const inv = await routeOf(orgId, p.kind, p.subkind, p.data, p.addresseeUserId);
        if (inv?.route === 'ada') {
          out.push(heldForAda(input, ev, p.subkind ?? p.kind, involvementDeadline()));
          continue;
        }
        if (inv?.route === 'report') {
          out.push(
            input,
            ...reportOnlyEvents(input, p.deskItemId, p.title, p.subkind ?? p.kind, inv.level, p),
          );
          continue;
        }
        // A shift loop burns tokens while it runs (owner decision B1): its alert is never held.
        const loop = subkind === DESK_SUBKIND.loopBackoff;
        const urgent = p.blocking || p.pinned || p.kind !== 'alert' || loop;
        if (urgent) out.push(input);
        else out.push({ ...input, event: { ...ev, payload: { ...p, triage: { deadline: deadline() } } } });
        continue;
      }
      if (ev.type === 'QuestionRaised') {
        const p = ev.payload;
        const inv = await routeOf(orgId, 'question', p.subkind, p.data, p.addresseeUserId);
        // GWP-615: an owner-only question is never held for Ada: it is the owner's decision.
        const ownerOnly = Boolean((p.data as { ownerOnly?: unknown } | undefined)?.ownerOnly);
        if (inv?.route === 'ada' && !ownerOnly) {
          out.push(heldForAda(input, ev, p.subkind ?? 'question', involvementDeadline()));
          continue;
        }
        // The DevOps engineer's working-branch question is a non-urgent item unless it holds back a commit: held for
        // the CEO's triage like other non-urgent items (it may answer from the ledger or pass it on).
        if (
          (p.subkind ?? '') === WORKING_BRANCH_SUBKIND &&
          !p.blocking &&
          p.routedTo === 'manager' &&
          p.askedBy.kind === 'agent' &&
          (await ceoHolds(orgId))
        ) {
          out.push({ ...input, event: { ...ev, payload: { ...p, triage: { deadline: deadline() } } } });
          continue;
        }
      }
      out.push(input);
    }
    return out;
  };
}

/** The same event with an involvement hold: off the owner's Desk, for Ada, even when it is blocking or pinned. */
function heldForAda(input: AppendInput, ev: DomainEvent, matter: string, deadline: string): AppendInput {
  const e = ev as Extract<DomainEvent, { type: 'DeskItemCreated' | 'QuestionRaised' }>;
  return {
    ...input,
    event: { ...e, payload: { ...e.payload, triage: { deadline, involvement: matter } } } as DomainEvent,
  } as AppendInput;
}

/** A report-only notice (GW2-07 section 3): the item is closed at once and the handling is recorded for the report. */
function reportOnlyEvents(
  input: AppendInput,
  deskItemId: string,
  title: string,
  matter: string,
  level: 'hands_off' | 'check_ins' | 'hands_on',
  p: { projectId?: string | undefined; cardId?: string | undefined },
): AppendInput[] {
  const orgId = input.scope.orgId as string;
  const scope = p.projectId ? projectScope(orgId, p.projectId) : input.scope;
  return [
    {
      streamId: streamId.desk(deskItemId),
      event: {
        type: 'DeskItemResolved',
        payload: { deskItemId, resolution: 'dismissed', note: 'Handled by the team', by: systemBy },
      },
      actor: actorOf(systemBy),
      scope,
    },
    {
      streamId: streamId.ceo(orgId),
      event: {
        type: 'InvolvementDecisionTaken',
        payload: {
          decisionId: randomUUID(),
          orgId,
          ...(p.projectId ? { projectId: p.projectId } : {}),
          ...(p.cardId ? { cardId: p.cardId } : {}),
          section: 'handled',
          matter: `section3:${matter}`.slice(0, 80),
          basis: 'level',
          level,
          what: title.slice(0, 300),
          why: 'The team handled this; at your involvement level it is reported, not asked.',
          subject: { kind: 'desk_item', id: deskItemId, label: title.slice(0, 300) },
          deskItemId,
          reversible: false,
        },
      },
      actor: actorOf(systemBy),
      scope: input.scope,
    },
  ];
}
