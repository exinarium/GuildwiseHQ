/** Checks an edited plan in the browser with the same type and rules the server uses. */
import { type ProjectPlan, ProjectPlanSchema } from '@aom/shared';
import { W_KEY_TAKEN, W_SECRET } from './words.ts';

export type PlanErrors = Partial<Record<'name' | 'key' | 'repository' | 'firstCards' | 'plan', string>>;

/** Field messages for an invalid plan, or null when it may be saved. `takenKeys`: keys of the org's projects. */
export function checkPlan(plan: ProjectPlan, takenKeys: readonly string[]): PlanErrors | null {
  const errors: PlanErrors = {};
  const r = ProjectPlanSchema.safeParse(plan);
  if (!r.success) {
    for (const issue of r.error.issues) {
      const head = issue.path[0];
      const field =
        head === 'name' || head === 'key' || head === 'repository' || head === 'firstCards' ? head : 'plan';
      const message = issue.message === W_SECRET ? W_SECRET : issue.message;
      errors[field] ??= message;
    }
  }
  if (!errors.key && takenKeys.some((k) => k.toUpperCase() === plan.key)) errors.key = W_KEY_TAKEN;
  return Object.keys(errors).length ? errors : null;
}
