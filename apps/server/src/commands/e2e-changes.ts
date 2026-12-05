import { randomUUID } from 'node:crypto';
import {
  E2E_CHANGE_ROLES,
  E2E_CHANGES_PER_CARD_MAX,
  type E2eChangeEntry,
  E2eChangeEntrySchema,
  E2eChangeInputSchema,
  type E2eChangeSource,
  e2eTestPathMatcher,
  openE2eChanges,
  type RoutedE2eChange,
  streamId,
  type TestEvidence,
} from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one, type Row } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import type { AppendInput } from '../eventstore/types.ts';
import { agentActor, cardMessage, projectScope, SYSTEM_ACTOR } from './common.ts';

type RpcResult = [boolean, unknown?, string?];

/** The card's stored entries (cards.e2e_changes); invalid items are dropped. */
export function e2eChangesOf(card: Row): E2eChangeEntry[] {
  const raw = Array.isArray(card.e2e_changes) ? card.e2e_changes : [];
  const out: E2eChangeEntry[] = [];
  for (const item of raw) {
    const parsed = E2eChangeEntrySchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

/** Appends an entry (projection of E2eChangeRequired): deduplicated by id, and by an equal open entry (paths and change). */
export function appendE2eChange(list: readonly E2eChangeEntry[], entry: E2eChangeEntry): E2eChangeEntry[] {
  if (list.some((e) => e.id === entry.id)) return [...list];
  if (list.some((e) => e.status === 'open' && e.change === entry.change && sameSet(e.paths, entry.paths)))
    return [...list];
  return [...list, entry];
}

/** Applies a tester's result to an entry (projection of E2eChangeResolved). */
export function resolveE2eChange(
  list: readonly E2eChangeEntry[],
  r: { entryId: string; made: boolean; commit?: string; why?: string },
): E2eChangeEntry[] {
  return list.map((e) => {
    if (e.id !== r.entryId) return e;
    const { commit: _c, why: _w, ...rest } = e;
    return r.made
      ? { ...rest, status: 'made' as const, ...(r.commit ? { commit: r.commit } : {}) }
      : { ...rest, status: 'not_made' as const, ...(r.why ? { why: r.why } : {}) };
  });
}

const entryLine = (n: number, e: { paths: string[]; change: string }): string =>
  `E2E change required (${n}): ${e.paths.join(', ')} — ${e.change}. The tester makes it in the Test stage.`;

/** Why these paths may not be recorded (outside the project's E2E test content), or null. */
function pathProblem(paths: readonly string[], e2eGlobs: readonly string[]): string | null {
  const isE2e = e2eTestPathMatcher(e2eGlobs);
  const bad = paths.filter((p) => p.startsWith('/') || p.split('/').includes('..') || !isE2e(p));
  return bad.length > 0
    ? `${bad.join(', ')} ${bad.length === 1 ? 'is' : 'are'} not an E2E spec of this project (${e2eGlobs.join(', ') || 'no E2E paths configured'})`
    : null;
}

function newEntry(
  input: { paths: string[]; change: string; note?: string },
  source: E2eChangeSource,
  agentId: string | undefined,
): E2eChangeEntry {
  return {
    id: randomUUID(),
    paths: input.paths,
    change: input.change,
    source,
    ...(input.note ? { note: input.note } : {}),
    ...(agentId ? { agentId } : {}),
    at: new Date().toISOString(),
    status: 'open',
  };
}

function requiredEvents(card: Row, entry: E2eChangeEntry, actorAgentId: string | undefined): AppendInput {
  return {
    streamId: streamId.card(card.id),
    event: { type: 'E2eChangeRequired', payload: { cardId: card.id, entry } },
    actor: actorAgentId ? agentActor(actorAgentId) : SYSTEM_ACTOR,
    scope: projectScope(card.org_id, card.project_id),
  } as AppendInput;
}

/**
 * `aom e2e-change --path <spec>... --change "<what>"`: the planner, the architect or a reviewer records a change to an
 * existing E2E spec of the shift's own card for the tester. The source is the agent's role (never a param); the runner
 * already checked that each spec exists at its checkout.
 */
export async function cardE2eChangeRpc(
  ctx: Ctx,
  shift: Row,
  params: Record<string, unknown>,
): Promise<RpcResult> {
  const agent = await one(ctx.pool, 'SELECT id, name, role_key FROM agents WHERE id=$1', [shift.agent_id]);
  if (!agent || !(E2E_CHANGE_ROLES as readonly string[]).includes(agent.role_key))
    return [false, undefined, 'only the planner, the architect or a reviewer records an E2E change'];
  if (!shift.card_id) return [false, undefined, 'this shift has no card'];
  const parsed = E2eChangeInputSchema.safeParse({ paths: params.paths, change: params.change });
  if (!parsed.success)
    return [false, undefined, 'aom e2e-change needs --path <spec> (1 to 10) and --change "<what to change>"'];
  const input = { paths: [...new Set(parsed.data.paths)], change: parsed.data.change };
  let result: RpcResult = [false, undefined, 'card not found'];
  await withAppendTx(ctx.pool, async (tx) => {
    const card = (await one(tx, 'SELECT * FROM cards WHERE id=$1 FOR UPDATE', [shift.card_id])) as
      | Row
      | undefined;
    if (!card) return;
    const project = await one(tx, 'SELECT e2e_globs FROM projects WHERE id=$1', [card.project_id]);
    const problem = pathProblem(input.paths, (project?.e2e_globs as string[] | undefined) ?? []);
    if (problem) {
      result = [false, undefined, problem];
      return;
    }
    const list = e2eChangesOf(card);
    const open = openE2eChanges(list);
    if (open.length >= E2E_CHANGES_PER_CARD_MAX) {
      result = [
        false,
        undefined,
        `${card.ref} already has ${open.length} open E2E changes (the most a card holds)`,
      ];
      return;
    }
    const entry = newEntry(input, agent.role_key as E2eChangeSource, agent.id);
    if (appendE2eChange(list, entry).length === list.length) {
      result = [true, { message: `This E2E change is already recorded on ${card.ref}.` }];
      return;
    }
    await ctx.store.append(
      [
        requiredEvents(card, entry, agent.id),
        cardMessage(card, { kind: 'agent', agentId: agent.id }, 'comment', entryLine(open.length + 1, entry)),
      ],
      { tx },
    );
    result = [true, { message: `Recorded as E2E change required (${open.length + 1}) on ${card.ref}.` }];
  });
  return result;
}

/**
 * The entries of a runner-composed comment (a refused builder spec edit the runner left out of the branch): one
 * E2eChangeRequired each, source `refused_builder_handoff`. Paths outside the E2E globs, duplicates and entries past the
 * cap are dropped.
 */
export function routedE2eChangeEvents(
  card: Row,
  entries: readonly RoutedE2eChange[],
  builderAgentId: string | undefined,
  e2eGlobs: readonly string[],
): AppendInput[] {
  let list = e2eChangesOf(card);
  const out: AppendInput[] = [];
  for (const raw of entries) {
    if (pathProblem(raw.paths, e2eGlobs)) continue;
    if (openE2eChanges(list).length >= E2E_CHANGES_PER_CARD_MAX) break;
    const entry = newEntry(raw, 'refused_builder_handoff', builderAgentId);
    const next = appendE2eChange(list, entry);
    if (next.length === list.length) continue;
    list = next;
    out.push(requiredEvents(card, entry, undefined));
  }
  return out;
}

/** A tester's per-entry results (TestEvidence.e2eChanges, filled by the runner): E2eChangeResolved plus a thread line. */
export function e2eResolvedEvents(card: Row, evidence: TestEvidence, testerAgentId: string): AppendInput[] {
  const list = e2eChangesOf(card);
  const out: AppendInput[] = [];
  for (const r of evidence.e2eChanges ?? []) {
    const i = list.findIndex((e) => e.id === r.entryId);
    const entry = list[i];
    if (!entry || entry.status !== 'open') continue;
    const n = openE2eChanges(list).findIndex((e) => e.id === r.entryId) + 1;
    out.push({
      streamId: streamId.card(card.id),
      event: {
        type: 'E2eChangeResolved',
        payload: {
          cardId: card.id,
          entryId: r.entryId,
          made: r.made,
          ...(r.commit ? { commit: r.commit } : {}),
          ...(r.why ? { why: r.why } : {}),
          agentId: testerAgentId,
        },
      },
      actor: agentActor(testerAgentId),
      scope: projectScope(card.org_id, card.project_id),
    } as AppendInput);
    out.push(
      cardMessage(
        card,
        { kind: 'system' },
        'system',
        `E2E change ${n} (${entry.paths.join(', ')}): ${r.made ? `made in ${(r.commit ?? '').slice(0, 7) || 'a commit of this shift'}` : `not made: ${r.why ?? 'no reason given'}`}`,
      ),
    );
  }
  return out;
}
