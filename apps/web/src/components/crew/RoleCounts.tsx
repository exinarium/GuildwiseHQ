import {
  belowMinimum,
  type CrewSlot,
  crewCoverageLine,
  crewMinimum,
  getBuiltinRole,
  PLAN_MAX_PER_ROLE,
  type PlanDraftDto,
  type ProjectPlan,
  planCrewRoles,
  roleReason,
  workflowForPlan,
} from '@aom/shared';
import { Minus, Plus } from 'lucide-react';
import { Button } from '../ui.tsx';
import { BELOW_MINIMUM, DOCS_SWITCH, REUSED_EVERYWHERE, REUSED_ON_TEAM, ROLE_NEW } from './words.ts';

type Plan = Pick<ProjectPlan, 'crew' | 'builtWith'>;

/** The role's title on the plan screen. */
const roleTitle = (roleKey: string): string => getBuiltinRole(roleKey)?.name ?? roleKey.replace(/_/g, ' ');

/** People on the plan's crew. */
export const planTeamSize = (plan: Plan): number => planCrewRoles(plan).reduce((n, r) => n + r.count, 0);

/**
 * The plan's Team section: one row per role with a stepper for how many people, the reason, and who it will be (from
 * the draft's staffing preview: people already in the organization, or new). The owner may go below the minimum the
 * workflow needs: the plan then says what is left out.
 */
export function RoleCounts({
  plan,
  onChange,
  staffing,
}: {
  plan: Plan;
  onChange: (crew: ProjectPlan['crew']) => void;
  staffing?: PlanDraftDto['staffing'];
}) {
  const roles = planCrewRoles(plan);
  const docs = plan.crew.docs ?? false;
  const def = workflowForPlan(plan.builtWith.chosen);
  const min = def ? crewMinimum({ workflow: def, docs }) : [];
  const setCount = (roleKey: string, count: number) =>
    onChange({
      ...plan.crew,
      roles: roles.map((r) => (r.roleKey === roleKey ? { ...r, count } : r)),
    });
  const setDocs = (on: boolean) => {
    const rest = roles.filter((r) => r.roleKey !== 'writer');
    onChange({
      ...plan.crew,
      docs: on,
      roles: on ? [...rest, { roleKey: 'writer', count: 1, reason: roleReason('writer', 1) }] : rest,
    });
  };
  const below = belowMinimum(roles, min);
  const counted = roles.filter((r) => r.count > 0);
  const coverage =
    below.length > 0 && def
      ? crewCoverageLine(
          {
            name: 'Your team',
            slots: counted.map((r) => ({ roleKey: r.roleKey }) as unknown as CrewSlot),
          },
          def,
        )
      : null;
  return (
    <div className="flex flex-col gap-3">
      <ul data-testid="plan-crew-roles" className="flex flex-col gap-2">
        {roles.map((r) => {
          const who = staffing?.roles.find((s) => s.roleKey === r.roleKey);
          return (
            <li
              key={r.roleKey}
              data-testid={`plan-role-${r.roleKey}`}
              className="flex flex-wrap items-center gap-3 rounded-control border border-line p-2 text-sm"
            >
              <span className="min-w-32 font-medium text-fg">{roleTitle(r.roleKey)}</span>
              <span className="flex items-center gap-1">
                <Button
                  size="sm"
                  aria-label={`Fewer ${roleTitle(r.roleKey)}`}
                  disabled={r.count <= 0}
                  onClick={() => setCount(r.roleKey, r.count - 1)}
                  data-testid={`plan-role-less-${r.roleKey}`}
                >
                  <Minus size={14} />
                </Button>
                <span data-testid={`plan-role-count-${r.roleKey}`} className="w-6 text-center tabular-nums">
                  {r.count}
                </span>
                <Button
                  size="sm"
                  aria-label={`More ${roleTitle(r.roleKey)}`}
                  disabled={r.count >= PLAN_MAX_PER_ROLE}
                  onClick={() => setCount(r.roleKey, r.count + 1)}
                  data-testid={`plan-role-more-${r.roleKey}`}
                >
                  <Plus size={14} />
                </Button>
              </span>
              <span className="flex-1 text-muted">{r.reason}</span>
              {who && (who.reuse.length > 0 || who.hire.length > 0) && (
                <span className="w-full text-xs text-subtle">
                  {who.reuse.length > 0 && (
                    <span data-testid={`plan-role-reuse-${r.roleKey}`}>
                      {who.reuse
                        .map((p) => (p.everywhere ? REUSED_EVERYWHERE(p.name) : REUSED_ON_TEAM(p.name)))
                        .join(', ')}
                    </span>
                  )}
                  {who.reuse.length > 0 && who.hire.length > 0 && ' · '}
                  {who.hire.length > 0 && (
                    <span data-testid={`plan-role-new-${r.roleKey}`}>{ROLE_NEW(who.hire)}</span>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={docs}
          onChange={(e) => setDocs(e.target.checked)}
          data-testid="plan-crew-docs"
        />
        {DOCS_SWITCH}
      </label>
      {below.length > 0 && (
        <p
          data-testid="plan-crew-below-min"
          role="status"
          className="rounded-control border border-warning-fill/40 bg-warning-soft px-3 py-2 text-sm text-warning-soft-fg"
        >
          {BELOW_MINIMUM}
          {coverage ?? below.map((b) => roleTitle(b.roleKey).toLowerCase()).join(', ')}
        </p>
      )}
    </div>
  );
}
