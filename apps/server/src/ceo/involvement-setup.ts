import {
  type CeoPolicy,
  CeoPolicySchema,
  type ChooseFirstInvolvementRequest,
  type ChooseFirstInvolvementResponse,
  INVOLVEMENT_KINDS,
  type InvolvementLevel,
  involvementLoosening,
  involvementOf,
  involvementPreset,
} from '@aom/shared';
import type { AuthSession } from '../auth/sessions.ts';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';
import { withAppendTx } from '../db/tx.ts';
import { badRequest, conflict, forbidden } from '../errors.ts';
import { appendPolicyVersion, isOrgOwner } from './commands.ts';
import { loadCeo } from './state.ts';

/**
 * The Owner's first answer to "How involved do you want to be?" (GW2-07 1.1). It applies only while nobody has chosen
 * (`involvement.chosen === false`, written when the organization is created); otherwise it changes nothing and returns
 * the stored level. Every setup flow saves through this one function.
 */
export async function chooseFirstInvolvement(
  ctx: Ctx,
  userId: AuthSession['user']['id'],
  orgId: string,
  answer: ChooseFirstInvolvementRequest,
  via: { kind: 'web' } | { kind: 'computer'; computerName: string } = { kind: 'web' },
): Promise<ChooseFirstInvolvementResponse> {
  return withAppendTx(ctx.pool, async (tx) => {
    if (!(await isOrgOwner(tx, userId, orgId))) throw forbidden('only the organization Owner can do this');
    const ceo = await loadCeo(tx, orgId);
    if (!ceo?.enabled) throw conflict('no_ceo', 'there is no CEO');
    // Read the raw block: an absent one is an organization that existed before involvement levels, never asked.
    if (ceo.policy.involvement?.chosen !== false)
      return { applied: false, level: involvementOf(ceo.policy).level };
    if (answer.kinds?.release_production === 'ada')
      throw badRequest('release_production_owner_only', 'Release to production stays with the Owner');
    const preset = involvementPreset(answer.level, answer.goWithRecommendations);
    const kinds = { ...preset.kinds, ...answer.kinds };
    const handSet = INVOLVEMENT_KINDS.filter((k) => kinds[k] !== preset.kinds[k]);
    const parsed = CeoPolicySchema.safeParse({
      ...ceo.policy,
      involvement: { ...preset, kinds, handSet, chosen: true },
      version: ceo.policyVersion + 1,
    });
    if (!parsed.success)
      throw badRequest(
        'invalid_policy',
        parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; '),
      );
    const next: CeoPolicy = parsed.data;
    // The setup answer is the Owner's explicit confirmation of any loosening, so it is recorded, not refused.
    const loosened = involvementLoosening(ceo.policy, next);
    await appendPolicyVersion(ctx, tx, orgId, ceo.policyVersion, next, userId, {
      note: via.kind === 'web' ? 'chosen during setup' : `chosen during setup on ${via.computerName}`,
      confirmedInvolvement: loosened,
    });
    return { applied: true, level: next.involvement?.level ?? answer.level };
  });
}

/**
 * The same answer relayed by a runner (`involvement.choice`: the desktop app or the terminal installer). Applied only
 * for an active, real computer that serves the organization and whose user is the organization's Owner. Anything else
 * answers `applied: false` with the stored level and no reason.
 */
export async function applyComputerInvolvementChoice(
  ctx: Ctx,
  workstationId: string,
  msg: {
    orgId: string;
    level: InvolvementLevel;
    kinds?: ChooseFirstInvolvementRequest['kinds'];
    goWithRecommendations?: boolean;
  },
): Promise<{ applied: boolean; level: InvolvementLevel }> {
  const stored = async (): Promise<InvolvementLevel> => {
    const ceo = await loadCeo(ctx.pool, msg.orgId);
    return ceo ? involvementOf(ceo.policy).level : msg.level;
  };
  const ws = await one(
    ctx.pool,
    `SELECT w.user_id, w.name FROM workstations w
       JOIN workstation_org_serving s ON s.workstation_id = w.id AND s.org_id = $2 AND s.serving
      WHERE w.id = $1 AND w.status = 'active' AND w.simulation_org_id IS NULL`,
    [workstationId, msg.orgId],
  );
  if (!ws) return { applied: false, level: await stored() };
  try {
    const r = await chooseFirstInvolvement(
      ctx,
      ws.user_id as string,
      msg.orgId,
      {
        level: msg.level,
        ...(msg.kinds ? { kinds: msg.kinds } : {}),
        ...(msg.goWithRecommendations === undefined
          ? {}
          : { goWithRecommendations: msg.goWithRecommendations }),
      },
      { kind: 'computer', computerName: String(ws.name ?? 'a computer') },
    );
    return r;
  } catch {
    // not the Owner, no CEO, a refused answer: nothing is applied and nothing leaks
    return { applied: false, level: await stored() };
  }
}
